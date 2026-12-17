import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./app.js";
import { createLogger } from "./logger.js";
import { CounterStore, RATE_LIMITS } from "./plugins/rate-limit.js";
import { WEBHOOK_LIMITS, WEBHOOK_RESPONSE_STATUSES } from "./routes/webhook.js";
import { REPOSITORY } from "./version.js";

test("GET /version names the public repository, the commit and the bundle hash", async () => {
  const app = await buildApp({ logger: createLogger(() => {}) });
  const r = await app.inject({ method: "GET", url: "/version" });
  await app.close();
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.equal(body.repository, REPOSITORY);
  assert.equal(typeof body.commit, "string");
  assert.equal(typeof body.buildDate, "string");
  assert.match(body.bundleSha256, /^[0-9a-f]{64}$/);
});

test("rate-limit counters are deleted when their window is over", () => {
  let now = 1_000_000;
  const store = new CounterStore(() => now);
  const seen: number[] = [];
  const record = (_: Error | null, result?: { current: number; ttl: number }) => {
    if (result) seen.push(result.current);
  };
  store.incr("198.51.100.1|/api/dns", record, RATE_LIMITS.WINDOW_MS);
  store.incr("198.51.100.1|/api/dns", record, RATE_LIMITS.WINDOW_MS);
  store.incr("198.51.100.2|/api/dns", record, RATE_LIMITS.WINDOW_MS);
  assert.deepEqual(seen, [1, 2, 1]);

  now += RATE_LIMITS.WINDOW_MS - 1;
  store.sweep(RATE_LIMITS.WINDOW_MS);
  assert.equal(store.counters.size, 2);

  now += 1;
  store.sweep(RATE_LIMITS.WINDOW_MS);
  assert.equal(store.counters.size, 0);

  // A new window starts from 1 again.
  store.incr("198.51.100.1|/api/dns", record, RATE_LIMITS.WINDOW_MS);
  assert.equal(seen.at(-1), 1);
  store.close();
});

test("rate-limit counters are capped; the oldest goes first", () => {
  const store = new CounterStore(Date.now, 3);
  for (const ip of ["a", "b", "c", "d"]) store.incr(ip, () => {}, RATE_LIMITS.WINDOW_MS);
  assert.deepEqual([...store.counters.keys()], ["b", "c", "d"]);
  store.close();
});

test("webhook bins: the limits the transparency page states", () => {
  assert.deepEqual(WEBHOOK_LIMITS, {
    BIN_TTL_MS: 2 * 60 * 60 * 1000,
    BIN_MAX_LIFETIME_MS: 24 * 60 * 60 * 1000,
    MAX_BINS: 400,
    MAX_REQUESTS_PER_BIN: 30,
    MAX_BODY_BYTES: 256 * 1024,
    MAX_HEADERS: 64,
    MAX_HEADER_VALUE: 1024,
    MAX_TOTAL_BYTES: 48 * 1024 * 1024,
    CAPTURE_BODY_LIMIT: 1024 * 1024,
  });
});

test("webhook bins: the response codes the tool page lists", () => {
  assert.deepEqual(
    [...WEBHOOK_RESPONSE_STATUSES],
    [200, 201, 202, 204, 400, 401, 403, 404, 410, 429, 500, 502, 503],
  );
});
