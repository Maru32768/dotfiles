import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join, resolve } from "node:path";

const LOCK_CANDIDATES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "go.sum",
  "mise.lock",
] as const;

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function fileHashOrNone(filePath: string | null): string {
  if (!filePath) return "none";
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Referenced file does not exist: ${abs}`);
  }
  return sha256(readFileSync(abs));
}

export function lockfilesHash(top: string): string {
  const parts: string[] = [];
  for (const name of LOCK_CANDIDATES) {
    const p = join(top, name);
    if (existsSync(p)) {
      parts.push(`${name}:${sha256(readFileSync(p))}`);
    }
  }
  return parts.length ? sha256(parts.join("\n")) : "none";
}

export function computeInputFingerprint(
  treeHash: string,
  baseSha: string,
  specHash: string,
  gateDefHash: string,
  lockHash: string,
): string {
  const payload = JSON.stringify({
    tree: treeHash,
    base: baseSha,
    spec: specHash,
    gates: gateDefHash,
    locks: lockHash,
    env: { platform: platform(), arch: arch(), node: process.version },
  });
  return sha256(payload);
}
