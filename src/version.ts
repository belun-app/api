import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * What is running, for GET /version.
 *
 * `commit` and `buildDate` are written into the bundle when it is built: tsup.config.ts
 * replaces `process.env.BUILD_COMMIT` and `process.env.BUILD_DATE` below with the values
 * of those variables at build time (the release script sets them to the public
 * repository's commit and the build time). They cannot be changed by the environment of
 * the running process. Without them (a development run) both read "unknown".
 *
 * `bundleSha256` is the SHA-256 of the file this code runs from (dist/index.js on the
 * server), computed once at start-up. Building the same commit with the same
 * BUILD_COMMIT and BUILD_DATE gives the same file, so the hash can be compared with a
 * build of the public source (see the README).
 */

export const REPOSITORY = "https://github.com/belun-app/api";

export interface BuildInfo {
  commit: string;
  buildDate: string;
  bundleSha256: string | null;
  repository: string;
}

const BAKED_COMMIT = process.env.BUILD_COMMIT ?? "unknown";
const BAKED_DATE = process.env.BUILD_DATE ?? "unknown";

function ownSha256(): string | null {
  try {
    return createHash("sha256")
      .update(readFileSync(fileURLToPath(import.meta.url)))
      .digest("hex");
  } catch {
    return null;
  }
}

let cached: BuildInfo | undefined;

export function buildInfo(): BuildInfo {
  cached ??= {
    commit: BAKED_COMMIT,
    buildDate: BAKED_DATE,
    bundleSha256: ownSha256(),
    repository: REPOSITORY,
  };
  return cached;
}
