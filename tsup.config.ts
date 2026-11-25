import { defineConfig } from "tsup";

/**
 * One ESM file, dist/index.js; the runtime dependencies (fastify, harper.js, ...) stay
 * external and are installed from package-lock.json on the server.
 *
 * BUILD_COMMIT and BUILD_DATE are read from the environment of the build and written
 * into the bundle as constants (see src/version.ts). They are always defined, as
 * "unknown" when not set, so the running server never reads them from its own
 * environment. The same commit built with the same two values gives the same
 * dist/index.js byte for byte.
 */
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  outDir: "dist",
  target: "node20",
  clean: true,
  env: {
    BUILD_COMMIT: process.env.BUILD_COMMIT || "unknown",
    BUILD_DATE: process.env.BUILD_DATE || "unknown",
  },
});
