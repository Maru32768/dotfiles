import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { changedFilesSince, parseRemoteRepoSlug } from "../src/git.ts";
import {
  classifyFailure,
  detectGatesConfigWeakening,
  loadBaseRepoConfig,
  loadRepoConfig,
  matchesAny,
  resolveGates,
  runShellOrExec,
} from "../src/gates.ts";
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
  protected_acceptance_tests: ["tests/acceptance/**", ".jigu/gates.json"],
};

test("matchesAny handles nested globs, dotfiles, and Windows separators via picomatch", () => {
  assert.equal(matchesAny("src/ui/view.tsx", ["src/ui/**"]), true);
  assert.equal(matchesAny("src\\ui\\nested\\view.tsx", ["src/ui/**"]), true);
  assert.equal(matchesAny(".github/workflows/ci.yml", [".github/**"]), true);
  assert.equal(matchesAny("src/core/db.ts", ["src/ui/**"]), false);
  assert.equal(matchesAny("src/core/db.ts", []), false);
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

test("U-1: duplicate gate names are rejected by the schema and by resolveGates", () => {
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
    assert.deepEqual(loadBaseRepoConfig(r.dir, head), { status: "missing" });
    writeConfig(r.dir, BASE_CFG);
    assert.deepEqual(resolveGates(r.dir, head, []).gateConfigWeakenings, []);
  } finally {
    r.cleanup();
  }
});

const wt = (config: RepoGatesConfig) => ({ config, exists: true });

test("U-3: detectGatesConfigWeakening catches every weakening vector", () => {
  const base = { status: "ok" as const, config: BASE_CFG };
  assert.deepEqual(detectGatesConfigWeakening(base, { config: {}, exists: false }), ["gates_config_deleted"]);
  assert.deepEqual(detectGatesConfigWeakening(base, wt({ ...BASE_CFG, default_gates: [] })), [
    "default_gate_removed:unit",
  ]);
  assert.deepEqual(
    detectGatesConfigWeakening(
      base,
      wt({ ...BASE_CFG, default_gates: [{ name: "unit", cmd: ["true"], envBlockedExitCodes: [75, 1] }] }),
    ),
    ["default_gate_cmd_changed:unit", "default_gate_env_codes_changed:unit"],
  );
  assert.deepEqual(detectGatesConfigWeakening(base, wt({ ...BASE_CFG, path_addons: [] })), ["path_addon_removed:ui"]);
  assert.deepEqual(
    detectGatesConfigWeakening(
      base,
      wt({ ...BASE_CFG, path_addons: [{ name: "ui", patterns: ["ui/**"], cmd: ["true"], envBlockedExitCodes: [1] }] }),
    ),
    ["path_addon_cmd_changed:ui", "path_addon_env_codes_changed:ui", "path_addon_patterns_reduced:ui"],
  );
  assert.deepEqual(detectGatesConfigWeakening(base, wt({ ...BASE_CFG, protected_acceptance_tests: [] })), [
    "protected_pattern_removed:tests/acceptance/**",
    "protected_pattern_removed:.jigu/gates.json",
  ]);
  assert.deepEqual(detectGatesConfigWeakening({ status: "invalid", reason: "bad" }, wt(BASE_CFG)), [
    "base_config_invalid:bad",
  ]);
});

test("U-4: purely additive .jigu/gates.json changes are not weakenings", () => {
  const added: RepoGatesConfig = {
    default_gates: [
      { name: "unit", cmd: ["npm", "test"], envBlockedExitCodes: [75, 75] },
      { name: "lint", cmd: ["npm", "run", "lint"] },
    ],
    path_addons: [
      { name: "ui", patterns: ["web/**", "ui/**", "app/**"], cmd: ["npm", "run", "ui"] },
      { name: "db", patterns: ["db/**"], cmd: ["npm", "run", "db"] },
    ],
    protected_acceptance_tests: [".jigu/gates.json", "tests/acceptance/**", "tests/golden/**"],
  };
  assert.deepEqual(detectGatesConfigWeakening({ status: "ok", config: BASE_CFG }, { config: added, exists: true }), []);
});

test("U-5: an unreadable base config fails closed", () => {
  const r = tempRepo();
  try {
    writeConfig(r.dir, "{ not json");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "broken"]);
    const broken = r.git(["rev-parse", "HEAD"]);
    const res = loadBaseRepoConfig(r.dir, broken);
    assert.equal(res.status, "invalid");
    writeConfig(r.dir, BASE_CFG);
    assert.match(resolveGates(r.dir, broken, []).gateConfigWeakenings[0] ?? "", /^base_config_invalid:/);

    assert.throws(() => loadBaseRepoConfig(r.dir, "0".repeat(40)), /Base commit not available/);

    // Valid JSON in the blob, so only the mode check can reject it.
    const blob = spawnSync("git", ["-C", r.dir, "hash-object", "-w", "--stdin"], {
      input: JSON.stringify(BASE_CFG),
      encoding: "utf8",
    }).stdout.trim();
    r.git(["update-index", "--add", "--cacheinfo", `120000,${blob},.jigu/gates.json`]);
    r.git(["commit", "-q", "-m", "symlink"]);
    assert.deepEqual(loadBaseRepoConfig(r.dir, r.git(["rev-parse", "HEAD"])), {
      status: "invalid",
      reason: "base .jigu/gates.json is not a regular file (mode 120000)",
    });
  } finally {
    r.cleanup();
  }
});

test("U-6: a symlinked worktree .jigu/gates.json is refused", (t) => {
  const r = tempRepo();
  try {
    const outside = join(r.dir, "..", `outside-${Date.now()}.json`);
    writeFileSync(outside, JSON.stringify(BASE_CFG), "utf8");
    mkdirSync(join(r.dir, ".jigu"), { recursive: true });
    try {
      symlinkSync(outside, join(r.dir, ".jigu", "gates.json"), "file");
    } catch {
      rmSync(outside, { force: true });
      t.skip("cannot create symlinks here");
      return;
    }
    assert.throws(() => loadRepoConfig(r.dir), /must be a regular file/);
    rmSync(outside, { force: true });
  } finally {
    r.cleanup();
  }
});

test("U-6b: a symlinked or junctioned .jigu directory is refused", (t) => {
  const r = tempRepo();
  const outside = mkdtempSync(join(tmpdir(), "jigu-outside-"));
  try {
    writeFileSync(join(outside, "gates.json"), JSON.stringify(BASE_CFG), "utf8");
    try {
      symlinkSync(outside, join(r.dir, ".jigu"), "junction");
    } catch {
      t.skip("cannot create directory links here");
      return;
    }
    assert.throws(() => loadRepoConfig(r.dir), /must be a regular directory/);
  } finally {
    r.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("U-7: changedFilesSince lists both sides of a move and keeps non-ASCII paths verbatim", () => {
  const r = tempRepo();
  try {
    mkdirSync(join(r.dir, "tests", "acceptance"), { recursive: true });
    writeFileSync(join(r.dir, "tests", "acceptance", "a.test.js"), "// a\n", "utf8");
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "init"]);
    const head = r.git(["rev-parse", "HEAD"]);
    r.git(["mv", "tests/acceptance/a.test.js", "moved.test.js"]);
    writeFileSync(join(r.dir, "日本語 a.txt"), "x\n", "utf8");
    assert.deepEqual(changedFilesSince(r.dir, head), ["moved.test.js", "tests/acceptance/a.test.js", "日本語 a.txt"]);
  } finally {
    r.cleanup();
  }
});

test("U-8: runShellOrExec expands {base_sha} and {artifacts_dir} and executes npm on Windows", () => {
  const res = runShellOrExec(
    [process.execPath, "-e", "console.log(process.argv.slice(1).join(' '))", "{base_sha}", "{artifacts_dir}/x"],
    tmpdir(),
    "/art",
    "abc123",
  );
  assert.equal(res.rc, 0);
  assert.equal(res.stdout.trim(), "abc123 /art/x");

  const npmRes = runShellOrExec(["npm", "--version"], tmpdir(), "/art", "abc123");
  assert.equal(npmRes.rc, 0, npmRes.stderr);
});

test("U-9: verification-harness templates/gates.json and dot_config/jigu/repos/*.json match RepoGatesConfigSchema", () => {
  const tplPath = resolve(import.meta.dirname, "../../dot_agents/skills/verification-harness/templates/gates.json");
  const parsed = RepoGatesConfigSchema.safeParse(JSON.parse(readFileSync(tplPath, "utf8")));
  assert.equal(parsed.success, true);

  const reposDir = resolve(import.meta.dirname, "../../dot_config/jigu/repos");
  const repoConfigs = readdirSync(reposDir).filter((f) => f.endsWith(".json"));
  assert.ok(repoConfigs.length >= 2);
  for (const file of repoConfigs) {
    const res = RepoGatesConfigSchema.safeParse(JSON.parse(readFileSync(join(reposDir, file), "utf8")));
    assert.equal(res.success, true, `Invalid schema in ${file}`);
  }
});

test("U-10: parseRemoteRepoSlug normalizes SSH and HTTPS remotes and loadRepoConfig falls back to external config", () => {
  assert.equal(parseRemoteRepoSlug("git@github.com:Maru32768/lattice.git"), "maru32768__lattice");
  assert.equal(parseRemoteRepoSlug("https://github.com/Maru32768/NoodleMap"), "maru32768__noodlemap");
  assert.equal(parseRemoteRepoSlug("https://github.com/Owner/Repo.git"), "owner__repo");
  assert.equal(parseRemoteRepoSlug("/tmp/local-bare.git"), null);

  const r = tempRepo();
  const cfgDir = mkdtempSync(join(tmpdir(), "jigu-ext-cfg-"));
  const prevCfgDir = process.env.JIGU_CONFIG_DIR;
  process.env.JIGU_CONFIG_DIR = cfgDir;
  try {
    r.git(["remote", "add", "origin", "git@github.com:ExampleOrg/DemoApp.git"]);
    assert.equal(loadRepoConfig(r.dir).exists, false);

    mkdirSync(join(cfgDir, "repos"), { recursive: true });
    writeFileSync(
      join(cfgDir, "repos", "exampleorg__demoapp.json"),
      JSON.stringify({ default_gates: [{ name: "ext-unit", cmd: ["node", "-e", "process.exit(0)"] }] }),
      "utf8",
    );
    const ext = loadRepoConfig(r.dir);
    assert.equal(ext.exists, true);
    assert.equal(ext.source, "external");
    assert.equal(ext.config.default_gates?.[0]?.name, "ext-unit");

    // In-repo .jigu/gates.json takes precedence over external config
    writeConfig(r.dir, BASE_CFG);
    const repo = loadRepoConfig(r.dir);
    assert.equal(repo.source, "repo");
    assert.equal(repo.config.default_gates?.[0]?.name, "unit");
  } finally {
    if (prevCfgDir === undefined) delete process.env.JIGU_CONFIG_DIR;
    else process.env.JIGU_CONFIG_DIR = prevCfgDir;
    r.cleanup();
    rmSync(cfgDir, { recursive: true, force: true });
  }
});
