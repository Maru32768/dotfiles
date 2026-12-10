import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configRoot } from "../gates.ts";
import { git, repoExternalSlugs, repoTop } from "../git.ts";
import type { RepoGatesConfig } from "../types.ts";

export interface SetupOptions {
  external: boolean;
  installHook: boolean;
  force: boolean;
  asJson: boolean;
}

interface PackageJsonShape {
  scripts?: Record<string, string>;
}

function readPackageScripts(pkgPath: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJsonShape;
    return parsed.scripts ?? {};
  } catch {
    return {};
  }
}

function detectRepoConfig(top: string): { config: RepoGatesConfig; detected: boolean; signals: string[] } {
  const defaultGates: NonNullable<RepoGatesConfig["default_gates"]> = [];
  const pathAddons: NonNullable<RepoGatesConfig["path_addons"]> = [];
  const signals: string[] = [];

  const rootPkg = join(top, "package.json");
  if (existsSync(rootPkg)) {
    const scripts = readPackageScripts(rootPkg);
    signals.push("package.json");
    if (scripts.check) {
      defaultGates.push({ name: "check", cmd: ["npm", "run", "check"] });
    } else {
      if (scripts.lint) defaultGates.push({ name: "lint", cmd: ["npm", "run", "lint"] });
      if (scripts.typecheck) defaultGates.push({ name: "typecheck", cmd: ["npm", "run", "typecheck"] });
      if (scripts.test) defaultGates.push({ name: "test", cmd: ["npm", "test"] });
    }
  }

  const webPkg = join(top, "web", "package.json");
  if (existsSync(webPkg)) {
    const scripts = readPackageScripts(webPkg);
    signals.push("web/package.json");
    if (scripts.check) {
      pathAddons.push({ name: "web-check", patterns: ["web/**"], cmd: ["npm", "--prefix", "web", "run", "check"] });
    } else if (scripts.test) {
      pathAddons.push({ name: "web-test", patterns: ["web/**"], cmd: ["npm", "--prefix", "web", "test"] });
    }
  }

  if (existsSync(join(top, "Cargo.toml"))) {
    signals.push("Cargo.toml");
    defaultGates.push({ name: "cargo-test", cmd: ["cargo", "test"] });
  }

  if (existsSync(join(top, "go.mod"))) {
    signals.push("go.mod");
    defaultGates.push({ name: "go-test", cmd: ["go", "test", "./..."] });
  }

  if (existsSync(join(top, "gradlew"))) {
    signals.push("gradlew");
    defaultGates.push({ name: "gradle-test", cmd: ["./gradlew", "test"] });
  } else if (existsSync(join(top, "server", "gradlew"))) {
    signals.push("server/gradlew");
    pathAddons.push({
      name: "server-test",
      patterns: ["server/**"],
      cmd: ["./server/gradlew", "-p", "server", "test"],
    });
  }

  if (existsSync(join(top, "pyproject.toml")) && defaultGates.length === 0) {
    signals.push("pyproject.toml");
    defaultGates.push({ name: "pytest", cmd: ["pytest"] });
  }

  const detected = defaultGates.length > 0 || pathAddons.length > 0;
  if (!detected) {
    return {
      detected: false,
      signals,
      config: {
        default_gates: [
          {
            name: "TODO-replace-me",
            cmd: ["node", "-e", "console.error('TODO: configure gates in .jigu/gates.json'); process.exit(1)"],
          },
        ],
        path_addons: [],
        protected_acceptance_tests: [".jigu/gates.json"],
      },
    };
  }

  // Promote first path_addon to default_gates if there were no root default gates.
  if (defaultGates.length === 0 && pathAddons.length > 0) {
    const first = pathAddons.shift();
    if (first) {
      defaultGates.push({ name: first.name, cmd: first.cmd });
    }
  }

  return {
    detected: true,
    signals,
    config: {
      default_gates: defaultGates,
      ...(pathAddons.length > 0 ? { path_addons: pathAddons } : {}),
      protected_acceptance_tests: [".jigu/gates.json"],
    },
  };
}

const HOOK_SNIPPET = [
  "# jigu pre-push guard (begin)",
  "if command -v jigu >/dev/null 2>&1; then",
  '  _jigu_in="$(mktemp)"',
  "  trap 'rm -f \"$_jigu_in\"' EXIT",
  '  cat > "$_jigu_in"',
  "  _jigu_rc=0",
  '  jigu guard pre-push --stdin --fail-open --remote "${1:-origin}" < "$_jigu_in" || _jigu_rc=$?',
  '  if [ "$_jigu_rc" -eq 1 ]; then exit 1; fi',
  '  exec < "$_jigu_in"',
  "fi",
  "# jigu pre-push guard (end)",
].join("\n");

function installLocalPrePushHook(top: string): {
  status: "installed" | "already_present" | "no_local_hooks_path";
  path?: string;
} {
  const localHooksPath = git(top, ["config", "--local", "--get", "core.hooksPath"]);
  if (localHooksPath.rc !== 0 || !localHooksPath.stdout) {
    return { status: "no_local_hooks_path" };
  }
  const hookDir = resolve(top, localHooksPath.stdout);
  mkdirSync(hookDir, { recursive: true });
  const prePush = join(hookDir, "pre-push");

  if (existsSync(prePush)) {
    const existing = readFileSync(prePush, "utf8");
    if (existing.includes("jigu guard pre-push") || existing.includes("jigu check-push")) {
      return { status: "already_present", path: prePush };
    }
    const nl = existing.includes("\r\n") ? "\r\n" : "\n";
    let updated: string;
    if (existing.startsWith("#!")) {
      const firstBreak = existing.indexOf("\n");
      if (firstBreak >= 0) {
        const shebang = existing.slice(0, firstBreak + 1);
        const body = existing.slice(firstBreak + 1);
        updated = `${shebang}${HOOK_SNIPPET.replaceAll("\n", nl)}${nl}${body}`;
      } else {
        updated = `${existing}${nl}${HOOK_SNIPPET.replaceAll("\n", nl)}${nl}`;
      }
    } else {
      updated = `${HOOK_SNIPPET.replaceAll("\n", nl)}${nl}${existing}`;
    }
    writeFileSync(prePush, updated, "utf8");
    try {
      chmodSync(prePush, 0o755);
    } catch {
      // ignore chmod errors on Windows
    }
    return { status: "installed", path: prePush };
  }

  writeFileSync(prePush, `#!/usr/bin/env bash\nset -euo pipefail\n${HOOK_SNIPPET}\n`, "utf8");
  try {
    chmodSync(prePush, 0o755);
  } catch {
    // ignore chmod errors on Windows
  }
  return { status: "installed", path: prePush };
}

export function cmdSetup(cwd: string, opts: SetupOptions): number {
  const top = repoTop(cwd);
  const slug = repoExternalSlugs(top)[0] ?? "repo";
  const cfgPath = opts.external ? join(configRoot(), "repos", `${slug}.json`) : join(top, ".jigu", "gates.json");

  let configStatus: "created" | "exists" | "todo_created" = "exists";
  let signals: string[] = [];
  let detected = true;

  if (!existsSync(cfgPath) || opts.force) {
    const res = detectRepoConfig(top);
    detected = res.detected;
    signals = res.signals;
    const cfgToWrite: RepoGatesConfig = opts.external
      ? {
          ...res.config,
          protected_acceptance_tests: (res.config.protected_acceptance_tests ?? []).filter(
            (p) => p !== ".jigu/gates.json",
          ),
        }
      : res.config;
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, `${JSON.stringify(cfgToWrite, null, 2)}\n`, "utf8");
    configStatus = detected ? "created" : "todo_created";
  }

  const hookResult = opts.installHook ? installLocalPrePushHook(top) : null;
  const ok = detected;
  const out = {
    ok,
    config_path: cfgPath,
    config_status: configStatus,
    signals,
    hook: hookResult,
    next: ok ? "jigu gate" : `Edit ${cfgPath} and run jigu gate`,
  };

  if (opts.asJson) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    if (configStatus === "exists") {
      console.log(`Already exists: ${cfgPath} (use --force to overwrite)`);
    } else if (configStatus === "created") {
      console.log(`Created ${cfgPath} (detected: ${signals.join(", ")})`);
    } else {
      console.error(`Created TODO template at ${cfgPath}: could not auto-detect project test commands.`);
    }
    if (hookResult) {
      console.log(`Hook: ${hookResult.status}${hookResult.path ? ` (${hookResult.path})` : ""}`);
    }
  }
  return ok ? 0 : 1;
}
