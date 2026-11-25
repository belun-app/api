#!/usr/bin/env node
/**
 * Compare the running server with a build of this repository.
 *
 *   node scripts/verify.mjs [--url https://api.belun.app/version] [--keep]
 *
 * 1. GET /version: the commit, the build date and the SHA-256 of the bundle the server
 *    runs.
 * 2. Check out that commit in a temporary git worktree, `npm ci`, and build it with the
 *    same BUILD_COMMIT and BUILD_DATE.
 * 3. Compare the SHA-256 of the new dist/index.js with the server's.
 *
 * Exit code 0 when the hashes match, 1 when they do not or a step failed.
 * --keep leaves the temporary worktree in place for a closer look.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "https://api.belun.app/version" },
    keep: { type: "boolean", default: false },
  },
});

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });
  if (r.status !== 0) throw new Error(`failed: ${cmd} ${args.join(" ")}`);
}

function git(args) {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

async function main() {
  const res = await fetch(values.url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${values.url}: HTTP ${res.status}`);
  const info = await res.json();
  console.log(`server: ${JSON.stringify(info, null, 2)}`);
  const { commit, buildDate, bundleSha256 } = info;
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error(`not a commit: ${commit}`);
  if (!/^[0-9a-f]{64}$/.test(bundleSha256 ?? "")) throw new Error("no bundle hash reported");

  if (!git(["cat-file", "-e", `${commit}^{commit}`]).ok) {
    console.log(`fetching ${commit}…`);
    run("git", ["fetch", "origin", commit]);
  }

  const dir = mkdtempSync(join(tmpdir(), "belun-api-verify-"));
  try {
    run("git", ["worktree", "add", "--detach", dir, commit]);
    run("npm", ["ci", "--ignore-scripts", "--no-fund"], { cwd: dir });
    run("npm", ["run", "build"], {
      cwd: dir,
      env: { ...process.env, BUILD_COMMIT: commit, BUILD_DATE: buildDate },
    });
    const ours = createHash("sha256")
      .update(readFileSync(join(dir, "dist", "index.js")))
      .digest("hex");
    console.log(`\nserver bundle: ${bundleSha256}\nyour build:    ${ours}`);
    if (ours !== bundleSha256) {
      console.log("DIFFERENT: the server does not report the bundle this commit builds to.");
      process.exitCode = 1;
    } else {
      console.log("MATCH: the server reports running the bundle this commit builds to.");
    }
  } finally {
    if (values.keep) console.log(`worktree kept at ${dir}`);
    else {
      git(["worktree", "remove", "--force", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(`verify: ${err.message}`);
  process.exit(1);
});
