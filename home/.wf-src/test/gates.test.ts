import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyFailure, loadRepoConfig, matchesAny } from "../src/gates.ts";

test("matchesAny handles nested globs, dotfiles, and Windows separators via picomatch", () => {
  assert.equal(matchesAny("src/ui/view.tsx", ["src/ui/**"]), true);
  assert.equal(matchesAny("src\\ui\\nested\\view.tsx", ["src/ui/**"]), true);
  assert.equal(matchesAny(".github/workflows/ci.yml", [".github/**"]), true);
  assert.equal(matchesAny("src/core/db.ts", ["src/ui/**"]), false);
  assert.equal(matchesAny("src/core/db.ts", []), false);
});

test("loadRepoConfig validates .wf/gates.json strictly with Zod", () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-cfg-"));
  try {
    mkdirSync(join(dir, ".wf"), { recursive: true });
    writeFileSync(
      join(dir, ".wf", "gates.json"),
      JSON.stringify({ default_gates: [{ name: "unit", cmd: ["npm", "test"] }], unknown_key: true }),
      "utf8",
    );
    assert.throws(() => loadRepoConfig(dir), /Invalid \.wf\/gates\.json schema/);

    writeFileSync(
      join(dir, ".wf", "gates.json"),
      JSON.stringify({ default_gates: [{ name: "unit", cmd: [] }] }),
      "utf8",
    );
    assert.throws(() => loadRepoConfig(dir), /Invalid \.wf\/gates\.json schema/);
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
