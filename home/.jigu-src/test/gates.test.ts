import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  classifyFailure,
  detectGatesConfigWeakening,
  isTestPath,
  loadBaseRepoConfig,
  loadRepoConfig,
  matchesAny,
  parseCmdArg,
  resolveGates,
  runShellOrExec,
} from "../src/gates.ts";
import { changedFilesSince, diffLineChangesSince, parseRemoteRepoSlug } from "../src/git.ts";
import { scanDiffForIntegrityViolations } from "../src/integrity.ts";
import { RepoGatesConfigSchema, type RepoGatesConfig } from "../src/types.ts";

function tempRepo(): { dir: string; git: (args: string[]) => string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "jigu-unit-"));
  const git = (args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  git(["config", "commit.gpgsign", "false"]);
  return { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}

function writeConfig(dir: string, cfg: unknown): void {
  mkdirSync(join(dir, ".jigu"), { recursive: true });
  writeFileSync(join(dir, ".jigu", "gates.json"), typeof cfg === "string" ? cfg : JSON.stringify(cfg), "utf8");
}

const BASE_CFG: RepoGatesConfig = {
  default_gates: [{ name: "unit", cmd: ["npm", "test"], envBlockedExitCodes: [75] }],
  path_addons: [{ name: "ui", patterns: ["ui/**", "web/**"], cmd: ["npm", "run", "ui"] }],
  audit_paths: ["tests/acceptance/**"],
};

test("matchesAny handles nested globs, dotfiles, and Windows separators via picomatch", () => {
  assert.equal(matchesAny("src/ui/view.tsx", ["src/ui/**"]), true);
  assert.equal(matchesAny("src\\ui\\nested\\view.tsx", ["src/ui/**"]), true);
  assert.equal(matchesAny(".github/workflows/ci.yml", [".github/**"]), true);
  assert.equal(matchesAny("src/core/db.ts", ["src/ui/**"]), false);
  assert.equal(matchesAny("src/core/db.ts", []), false);
});

test("isTestPath identifies common test files across JS/TS/Python/Java/Kotlin/Go", () => {
  assert.equal(isTestPath("e2e/login.spec.ts"), true);
  assert.equal(isTestPath("src/foo.test.tsx"), true);
  assert.equal(isTestPath("pkg/bar_test.go"), true);
  assert.equal(isTestPath("tests/test_api.py"), true);
  assert.equal(isTestPath("spigot-testing/src/test/java/ArgumentCoverageTest.java"), true);
  assert.equal(isTestPath("src/app.ts"), false);
});

test("loadRepoConfig validates .jigu/gates.json strictly with Zod", () => {
  const dir = mkdtempSync(join(tmpdir(), "jigu-cfg-"));
  try {
    mkdirSync(join(dir, ".jigu"), { recursive: true });
    writeFileSync(
      join(dir, ".jigu", "gates.json"),
      JSON.stringify({ default_gates: [{ name: "unit", cmd: ["npm", "test"] }], unknown_key: true }),
      "utf8",
    );
    assert.throws(() => loadRepoConfig(dir), /Invalid \.jigu\/gates\.json schema/);

    writeFileSync(
      join(dir, ".jigu", "gates.json"),
      JSON.stringify({ default_gates: [{ name: "unit", cmd: [] }] }),
      "utf8",
    );
    assert.throws(() => loadRepoConfig(dir), /Invalid \.jigu\/gates\.json schema/);

    writeFileSync(
      join(dir, ".jigu", "gates.json"),
      JSON.stringify({ default_gates: [{ name: "integrity", cmd: ["true"] }] }),
      "utf8",
    );
    assert.throws(() => loadRepoConfig(dir), /Reserved gate name: integrity/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("classifyFailure distinguishes timeouts from missing commands and limits regex to stderr tail", () => {
  assert.equal(classifyFailure(124, "ETIMEDOUT", "ETIMEDOUT"), "TEST_FAILED");
  assert.equal(classifyFailure(124, "ENOBUFS", "ENOBUFS"), "TEST_FAILED");
  assert.equal(classifyFailure(127, "spawn ENOENT", "ENOENT"), "ENV_BLOCKED");

  const noisyStderr = [
    "Error: ECONNREFUSED 127.0.0.1:5432",
    ...Array.from({ length: 25 }, () => "normal test line"),
  ].join("\n");
  assert.equal(classifyFailure(1, noisyStderr, null), "TEST_FAILED");
  assert.equal(classifyFailure(1, "connect ECONNREFUSED 127.0.0.1:5432", null), "ENV_BLOCKED");
});

test("U-1: duplicate and reserved gate names are rejected by schema and resolveGates", () => {
  const dupDefault = {
    default_gates: [
      { name: "unit", cmd: ["a"] },
      { name: "unit", cmd: ["b"] },
    ],
  };
  assert.equal(RepoGatesConfigSchema.safeParse(dupDefault).success, false);
  const dupAcross = {
    default_gates: [{ name: "unit", cmd: ["a"] }],
    path_addons: [{ name: "unit", patterns: ["x/**"], cmd: ["b"] }],
  };
  assert.equal(RepoGatesConfigSchema.safeParse(dupAcross).success, false);

  const r = tempRepo();
  try {
    writeConfig(r.dir, { default_gates: [{ name: "unit", cmd: ["a", "b"] }] });
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    const head = r.git(["rev-parse", "HEAD"]);
    assert.throws(() => resolveGates(r.dir, head, ["unit=true"]), /Duplicate gate name: unit/);
    assert.throws(() => resolveGates(r.dir, head, ["integrity=true"]), /Reserved gate name: integrity/);
    assert.throws(() => resolveGates(r.dir, head, ["x=true", "x=false"]), /Duplicate gate name: x/);
    assert.equal(resolveGates(r.dir, head, ["other=true"]).gates.length, 2);
  } finally {
    r.cleanup();
  }
});

test("U-2: a base without .jigu/gates.json allows introducing one", () => {
  const r = tempRepo();
  try {
    writeFileSync(join(r.dir, "a.txt"), "a\n", "utf8");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    const head = r.git(["rev-parse", "HEAD"]);
    writeConfig(r.dir, BASE_CFG);
    const base = loadBaseRepoConfig(r.dir, head);
    assert.equal(base.status, "missing");
    assert.deepEqual(detectGatesConfigWeakening(base, loadRepoConfig(r.dir)), []);
  } finally {
    r.cleanup();
  }
});

test("U-3: detectGatesConfigWeakening catches removals, edits, and new integrity ignores, while allowing additions", () => {
  const base = { status: "ok" as const, config: BASE_CFG, rawHash: "base-hash" };
  const ok = (config: RepoGatesConfig) => detectGatesConfigWeakening(base, { config, exists: true, source: "repo" });

  assert.deepEqual(ok(BASE_CFG), []);
  assert.deepEqual(
    ok({
      default_gates: [...(BASE_CFG.default_gates ?? []), { name: "lint", cmd: ["npm", "run", "lint"] }],
      path_addons: [
        { name: "ui", patterns: ["ui/**", "web/**", "css/**"], cmd: ["npm", "run", "ui"] },
        { name: "db", patterns: ["db/**"], cmd: ["npm", "run", "db"] },
      ],
      audit_paths: [...(BASE_CFG.audit_paths ?? []), "e2e/**"],
    }),
    [],
  );

  assert.deepEqual(detectGatesConfigWeakening(base, { config: {}, exists: false }), ["gates_config_deleted"]);
  assert.deepEqual(ok({ ...BASE_CFG, default_gates: [] }), ["default_gate_removed:unit"]);
  assert.deepEqual(ok({ ...BASE_CFG, default_gates: [{ name: "unit", cmd: ["true"], envBlockedExitCodes: [75] }] }), [
    "default_gate_cmd_changed:unit",
  ]);
  assert.deepEqual(
    ok({ ...BASE_CFG, default_gates: [{ name: "unit", cmd: ["npm", "test"], envBlockedExitCodes: [1] }] }),
    ["default_gate_env_codes_changed:unit"],
  );
  assert.deepEqual(ok({ ...BASE_CFG, path_addons: [] }), ["path_addon_removed:ui"]);
  assert.deepEqual(ok({ ...BASE_CFG, path_addons: [{ name: "ui", patterns: ["ui/**"], cmd: ["npm", "run", "ui"] }] }), [
    "path_addon_patterns_reduced:ui",
  ]);
  assert.deepEqual(ok({ ...BASE_CFG, audit_paths: [] }), ["audit_path_removed:tests/acceptance/**"]);
  assert.deepEqual(ok({ ...BASE_CFG, integrity: { ignore_paths: ["src/**"] } }), ["integrity_ignore_added:src/**"]);
});

test("U-4: scanDiffForIntegrityViolations detects cheats and allows neutral/removal changes", () => {
  // Clean diff
  assert.deepEqual(
    scanDiffForIntegrityViolations([
      { path: "src/app.ts", sign: "+", line: "export const n = 1;" },
      { path: "tests/app.test.ts", sign: "+", line: "test('works', () => expect(1).toBe(1));" },
    ]),
    [],
  );

  // .only/.only.each, .skip/.skip.each, Rust #[ignore] in src/, waitForTimeout, JSON array flags, and multi-occurrence suppressions
  const findings = scanDiffForIntegrityViolations([
    { path: "tests/app.test.ts", sign: "+", line: "test.only('focused', () => {});" },
    { path: "tests/app.test.ts", sign: "+", line: "test.only.each([1])('focused each', () => {});" },
    { path: "tests/app.test.ts", sign: "+", line: "it.skip('skipped', () => {});" },
    { path: "tests/app.test.ts", sign: "+", line: "it.skip.each([1])('skipped each', () => {});" },
    { path: "src/lib.rs", sign: "+", line: "#[ignore]" },
    { path: "e2e/home.spec.ts", sign: "+", line: "await page.waitForTimeout(500);" },
    { path: "package.json", sign: "+", line: '  "test": "vitest -u --retries 3"' },
    { path: ".jigu/gates.json", sign: "+", line: '  "cmd": ["vitest", "-u"]' },
    { path: ".jigu/gates.json", sign: "+", line: '  "cmd": ["playwright", "test", "--retries", "3"]' },
    { path: "src/app.ts", sign: "+", line: "const v = (a as any) + (b as any);" },
    { path: "src/old.ts", sign: "-", line: "const v = a as any;" },
  ]);
  assert.equal(findings.length, 11, findings.join("\n---\n"));
  assert.match(findings[0] ?? "", /focused test/);
  assert.match(findings[1] ?? "", /focused test/);
  assert.match(findings[2] ?? "", /skipped\/ignored test/);
  assert.match(findings[3] ?? "", /skipped\/ignored test/);
  assert.match(findings[4] ?? "", /skipped\/ignored test/);
  assert.match(findings[5] ?? "", /fixed sleep or retry/);
  assert.match(findings[6] ?? "", /snapshot auto-update/);
  assert.match(findings[7] ?? "", /fixed sleep or retry/);
  assert.match(findings[8] ?? "", /snapshot auto-update/);
  assert.match(findings[9] ?? "", /fixed sleep or retry/);
  assert.match(findings[10] ?? "", /grew by 1/);

  // Net-zero suppression move passes
  assert.deepEqual(
    scanDiffForIntegrityViolations([
      { path: "src/a.ts", sign: "-", line: "// @ts-ignore" },
      { path: "src/b.ts", sign: "+", line: "// @ts-ignore" },
    ]),
    [],
  );

  // Commented lines and markdown files do not trigger .only/waitForTimeout
  assert.deepEqual(
    scanDiffForIntegrityViolations([
      { path: "tests/app.test.ts", sign: "+", line: "// do not use test.only() or waitForTimeout()" },
      { path: "docs/testing.md", sign: "+", line: "vitest -u" },
    ]),
    [],
  );

  // ignore_paths excludes configured paths
  assert.deepEqual(
    scanDiffForIntegrityViolations(
      [{ path: "fixtures/bad.test.ts", sign: "+", line: "test.only('x', () => {})" }],
      ["fixtures/**"],
    ),
    [],
  );
});

test("U-5: changedFilesSince returns non-ASCII paths verbatim and catches renamed files under both paths", () => {
  const r = tempRepo();
  try {
    mkdirSync(join(r.dir, "tests", "日本語"), { recursive: true });
    writeFileSync(join(r.dir, "tests", "日本語", "a.test.js"), "v1\n", "utf8");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    const base = r.git(["rev-parse", "HEAD"]);

    r.git(["mv", "tests/日本語/a.test.js", "tests/moved.js"]);
    const changed = changedFilesSince(r.dir, base);
    assert.ok(changed.includes("tests/日本語/a.test.js"), `got: ${JSON.stringify(changed)}`);
    assert.ok(changed.includes("tests/moved.js"), `got: ${JSON.stringify(changed)}`);
  } finally {
    r.cleanup();
  }
});

test("U-6: parseRemoteRepoSlug normalizes SSH and HTTPS remote URLs", () => {
  assert.equal(parseRemoteRepoSlug("git@github.com:Maru32768/Lattice.git"), "maru32768__lattice");
  assert.equal(parseRemoteRepoSlug("https://github.com/Maru32768/noodlemap.git"), "maru32768__noodlemap");
  assert.equal(parseRemoteRepoSlug("ssh://git@github.com/Owner/Repo"), "owner__repo");
  assert.equal(parseRemoteRepoSlug("not-a-url"), null);
});

test("U-7: loadRepoConfig rejects a symlinked .jigu/gates.json", (t) => {
  const r = tempRepo();
  const outside = mkdtempSync(join(tmpdir(), "jigu-outside-"));
  try {
    writeFileSync(join(outside, "gates.json"), JSON.stringify({ default_gates: [] }), "utf8");
    mkdirSync(join(r.dir, ".jigu"), { recursive: true });
    try {
      symlinkSync(join(outside, "gates.json"), join(r.dir, ".jigu", "gates.json"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        t.skip("Windows symlink creation requires Developer Mode or elevation");
        return;
      }
      throw err;
    }
    assert.throws(() => loadRepoConfig(r.dir), /must be a regular file/);
  } finally {
    r.cleanup();
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("U-8: runShellOrExec invokes Windows .cmd shims and expands placeholders", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only .cmd shim fallback test");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "jigu-win-cmd-"));
  const artDir = join(dir, "artifacts");
  mkdirSync(artDir, { recursive: true });
  try {
    writeFileSync(join(dir, "tool.cmd"), '@echo off\r\necho %1 %2 > "%1\\out.txt"\r\nexit /b 0\r\n', "utf8");
    const res = runShellOrExec([join(dir, "tool"), "{artifacts_dir}", "{base_sha}"], dir, artDir, "abc12345");
    assert.equal(res.rc, 0, res.stderr);
    const files = readdirSync(artDir);
    assert.ok(files.includes("out.txt"));
    assert.match(readFileSync(join(artDir, "out.txt"), "utf8"), /abc12345/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("--cmd and argv select the same platform Gradle wrapper and preserve shell arguments and operators", () => {
  const dir = mkdtempSync(join(tmpdir(), "jigu-gradle-"));
  try {
    const sub = join(dir, "sub project");
    mkdirSync(sub);
    for (const root of [dir, sub]) {
      writeFileSync(join(root, "gradlew.bat"), "@echo off\r\necho bat [%~1][%~2][%~3]\r\n");
      writeFileSync(join(root, "gradlew"), `#!/bin/sh\nprintf 'sh [%s][%s][%s]\\n' "$@"\n`, { mode: 0o755 });
    }

    const args = ["build", "two words", "./gradlew"];
    const direct = runShellOrExec(["./gradlew", ...args], dir, dir, "");
    assert.equal(direct.rc, 0, direct.stderr);
    const platform = process.platform === "win32" ? "bat" : "sh";
    assert.equal(direct.stdout.trim(), `${platform} [build][two words][./gradlew]`);

    const paths = ["./gradlew", '"./sub project/gradlew"'];
    if (process.platform === "win32") paths.push(".\\gradlew.bat");
    for (const path of paths) {
      const gate = parseCmdArg(`ci=${path} build "two words" ./gradlew && echo done`);
      const result = runShellOrExec(gate.cmd, dir, dir, "");
      assert.equal(result.rc, 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), [direct.stdout.trim(), "done"]);
    }
    const literal = runShellOrExec(["echo ./gradlew"], dir, dir, "");
    assert.equal(literal.stdout.trim(), "./gradlew");

    if (process.platform === "win32") {
      mkdirSync(join(dir, "other"));
      writeFileSync(join(dir, "other", "gradlew.cmd"), "@exit /b 37\r\n");
      const fallback = runShellOrExec([".\\other\\gradlew && echo done"], dir, dir, "");
      assert.equal(fallback.rc, 37, fallback.stderr);
      assert.equal(fallback.stdout, "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("U-9: loadBaseRepoConfig throws when base commit is missing", () => {
  const r = tempRepo();
  try {
    writeFileSync(join(r.dir, "a.txt"), "a\n", "utf8");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    assert.throws(
      () => loadBaseRepoConfig(r.dir, "0000000000000000000000000000000000000000"),
      /Base commit not available/,
    );
  } finally {
    r.cleanup();
  }
});

test("U-10: external config in JIGU_CONFIG_DIR/repos/<slug>.json is loaded when .jigu/gates.json is absent", () => {
  const r = tempRepo();
  const cfgRoot = mkdtempSync(join(tmpdir(), "jigu-extcfg-"));
  const prev = process.env.JIGU_CONFIG_DIR;
  try {
    writeFileSync(join(r.dir, "a.txt"), "a\n", "utf8");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    r.git(["remote", "add", "origin", "git@github.com:Maru32768/DemoRepo.git"]);

    mkdirSync(join(cfgRoot, "repos"), { recursive: true });
    writeFileSync(
      join(cfgRoot, "repos", "maru32768__demorepo.json"),
      JSON.stringify({ default_gates: [{ name: "unit", cmd: ["npm", "test"] }] }),
      "utf8",
    );
    process.env.JIGU_CONFIG_DIR = cfgRoot;
    const loaded = loadRepoConfig(r.dir);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.source, "external");
    assert.equal(loaded.path, resolve(cfgRoot, "repos", "maru32768__demorepo.json"));
  } finally {
    if (prev === undefined) delete process.env.JIGU_CONFIG_DIR;
    else process.env.JIGU_CONFIG_DIR = prev;
    r.cleanup();
    rmSync(cfgRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("U-11: loadBaseRepoConfig fails closed on invalid base JSON and translates legacy protected_acceptance_tests for v4 migration", () => {
  const r = tempRepo();
  try {
    writeConfig(r.dir, "{not valid json");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "bad base"]);
    const badBase = r.git(["rev-parse", "HEAD"]);
    const badLoad = loadBaseRepoConfig(r.dir, badBase);
    assert.equal(badLoad.status, "invalid");
    assert.ok(
      detectGatesConfigWeakening(badLoad, { config: BASE_CFG, exists: true })[0]?.startsWith("base_config_invalid:"),
    );

    // Legacy v3 config with protected_acceptance_tests -> migrating to audit_paths passes without base_config_invalid
    writeConfig(r.dir, {
      default_gates: [{ name: "unit", cmd: ["npm", "test"] }],
      protected_acceptance_tests: ["e2e/**"],
    });
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "v3 base"]);
    const v3Base = r.git(["rev-parse", "HEAD"]);
    writeConfig(r.dir, {
      default_gates: [{ name: "unit", cmd: ["npm", "test"] }],
      audit_paths: ["e2e/**"],
    });
    const migratedBase = loadBaseRepoConfig(r.dir, v3Base);
    assert.equal(migratedBase.status, "ok");
    assert.deepEqual(detectGatesConfigWeakening(migratedBase, loadRepoConfig(r.dir)), []);
  } finally {
    r.cleanup();
  }
});

test("U-12: symlinked/junctioned .jigu directory is refused", (t) => {
  const r = tempRepo();
  const outside = mkdtempSync(join(tmpdir(), "jigu-dir-outside-"));
  try {
    writeFileSync(join(outside, "gates.json"), JSON.stringify({ default_gates: [] }), "utf8");
    try {
      symlinkSync(outside, join(r.dir, ".jigu"), process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        t.skip("Windows directory symlink/junction unavailable");
        return;
      }
      throw err;
    }
    assert.throws(() => loadRepoConfig(r.dir), /must be a regular directory/);
  } finally {
    r.cleanup();
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("U-13: diffLineChangesSince strips prefixes cleanly even under diff.mnemonicPrefix=true", () => {
  const r = tempRepo();
  try {
    r.git(["config", "diff.mnemonicPrefix", "true"]);
    mkdirSync(join(r.dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(r.dir, ".github", "workflows", "ci.yml"), "run: vitest\n", "utf8");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    const base = r.git(["rev-parse", "HEAD"]);
    writeFileSync(join(r.dir, ".github", "workflows", "ci.yml"), "run: vitest -u\n", "utf8");
    const changes = diffLineChangesSince(r.dir, base);
    assert.ok(changes.some((c) => c.path === ".github/workflows/ci.yml" && c.sign === "+"));
    const findings = scanDiffForIntegrityViolations(changes);
    assert.equal(findings.length, 1);
    assert.match(findings[0] ?? "", /snapshot auto-update/);
  } finally {
    r.cleanup();
  }
});

test("U-14: shipped verification-harness template and dot_config/jigu/repos/*.json match RepoGatesConfigSchema", () => {
  const dotfilesHome = resolve(import.meta.dirname, "../..");
  const targets = [
    join(dotfilesHome, "dot_agents", "skills", "verification-harness", "templates", "gates.json"),
    ...readdirSync(join(dotfilesHome, "dot_config", "jigu", "repos"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => join(dotfilesHome, "dot_config", "jigu", "repos", f)),
  ];
  assert.ok(targets.length >= 4);
  for (const filePath of targets) {
    const parsed = RepoGatesConfigSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
    assert.equal(parsed.success, true, `${filePath}: ${parsed.success ? "" : parsed.error.message}`);
  }
});
